"use strict";

const { runRootCommit } = require("./db-commit-kernel");

const { canAccessCreator } = require("../middleware/automation-permissions");
const { isOwner } = require("./team-access-control");
const { assertCreatorSessionTargetActive, publicState } = require("./creator-session-broker-service");
const { profilePublic } = require("./creator-network-profile-service");
const { opaqueProxyCredentialEnvelope } = require("./proxy-credentials");
const { desktopAuthorityProof, readCurrentDesktopMemberAuthority } = require("./desktop-current-access-authority-service");
const { currentCreatorCatalogGeneration } = require("./creator-human-management-authority-service");

function codedError(code, message, status = 409, extra = null) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (extra && typeof extra === "object") Object.assign(error, extra);
  return error;
}

const CREATOR_LOCAL_ERROR_CODES = new Set([
  "CREATOR_NOT_FOUND",
  "DESKTOP_SECRET_CREATOR_ACCESS_REVOKED",
  "CREATOR_SESSION_CREATOR_INACTIVE",
  "CREATOR_SESSION_LEGACY_ENVELOPE_UNSUPPORTED",
  "CREATOR_SESSION_CORRUPT",
  "CREATOR_PROXY_MISSING",
  "CREATOR_PROXY_OWNER_MISMATCH",
  "CREATOR_PROXY_DISABLED",
  "PROXY_E2E_OWNER_MISSING",
  "PROXY_LEGACY_CREDENTIALS_UNSUPPORTED",
  "PROXY_CREDENTIALS_CORRUPT",
  "CRYPTO_CREATOR_KEY_VERSION_CONFLICT",
  "CRYPTO_CREATOR_KEY_NOT_ENROLLED",
  "CRYPTO_OWNER_KEY_NOT_ENROLLED",
]);

// Only explicit, synchronous creator validation failures become item errors.
// Database and shared authority failures remain failures of the whole read.
function recordCreatorFailure(failures, creatorId, error) {
  if (!CREATOR_LOCAL_ERROR_CODES.has(error?.code)) throw error;
  if (!failures.has(creatorId)) {
    failures.set(creatorId, { code: error.code, message: error.message, status: error.status });
  }
}

function clean(value, max = 180) {
  const text = String(value || "").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function normalizeRequests(input) {
  const merged = new Map();
  for (const raw of Array.isArray(input) ? input : []) {
    const creatorId = clean(raw?.creatorId);
    if (!creatorId) continue;
    const current = merged.get(creatorId) || { creatorId, session: false, network: false };
    current.session = current.session || raw?.session === true;
    current.network = current.network || raw?.network === true;
    if (current.session || current.network) merged.set(creatorId, current);
  }
  return Array.from(merged.values());
}

async function serializableRead(db, work) {
  return runRootCommit(db, (context) => work(context.tx), {
    profile: "SECRET_READ", authority: { kind: "DESKTOP_SECRET" },
  });
}

function assertIdentity(identity, { agencyId, userId }) {
  if (!identity || identity.agencyId !== agencyId || identity.status !== "ACTIVE" || identity.revokedAt) {
    throw codedError("DESKTOP_SECRET_DEVICE_NOT_ENROLLED", "This device is not enrolled for client-side creator encryption", 403);
  }
  if (String(identity.userId || "") !== String(userId || "")) {
    throw codedError("DESKTOP_SECRET_DEVICE_USER_MISMATCH", "Device crypto identity belongs to another user", 403);
  }
}

function requiredKey(row, request) {
  const required = [];
  if (request.session && row.sessionState?.status === "ACTIVE") {
    if (String(row.sessionState.encryptionMode || "") !== "CLIENT_E2E_V1") {
      throw codedError("CREATOR_SESSION_LEGACY_ENVELOPE_UNSUPPORTED", "Legacy creator session envelopes are not supported", 409);
    }
    const version = Number(row.sessionState.keyVersion);
    if (!Number.isInteger(version) || version < 1) throw codedError("CREATOR_SESSION_CORRUPT", "Active creator session is missing keyVersion", 500);
    required.push(version);
  }
  if (request.network && String(row.networkProfile?.mode || "DIRECT") === "PROXY") {
    const proxy = row.networkProfile?.proxyEndpoint || null;
    if (!proxy || proxy.agencyId !== row.agencyId) throw codedError("CREATOR_PROXY_MISSING", "Assigned proxy endpoint no longer exists", 409);
    if (proxy.ownerCreatorId && proxy.ownerCreatorId !== row.id) throw codedError("CREATOR_PROXY_OWNER_MISMATCH", "Assigned proxy belongs to another creator encryption domain", 409);
    if (proxy.enabled === false) throw codedError("CREATOR_PROXY_DISABLED", "Assigned proxy endpoint is disabled", 409);
    if (proxy.hasCredentials) {
      if (!proxy.ownerCreatorId || proxy.ownerCreatorId !== row.id) throw codedError("PROXY_E2E_OWNER_MISSING", "Client-side encrypted proxy credentials are not bound to this creator", 409);
      const envelope = opaqueProxyCredentialEnvelope(proxy);
      required.push(Number(envelope.keyVersion));
    }
  }
  return Array.from(new Set(required));
}

function networkRuntime(row) {
  const profile = profilePublic(row.networkProfile, row);
  if (profile.mode !== "PROXY") return { ...profile, proxy: null };
  const proxy = row.networkProfile?.proxyEndpoint || null;
  if (!proxy || proxy.agencyId !== row.agencyId) throw codedError("CREATOR_PROXY_MISSING", "Assigned proxy endpoint no longer exists", 409);
  if (proxy.ownerCreatorId && proxy.ownerCreatorId !== row.id) throw codedError("CREATOR_PROXY_OWNER_MISMATCH", "Assigned proxy belongs to another creator encryption domain", 409);
  if (proxy.enabled === false) throw codedError("CREATOR_PROXY_DISABLED", "Assigned proxy endpoint is disabled", 409);
  const opaqueCredentials = proxy.hasCredentials ? opaqueProxyCredentialEnvelope(proxy) : null;
  return {
    ...profile,
    proxy: {
      id: proxy.id,
      label: proxy.label,
      type: proxy.type,
      host: proxy.host,
      port: proxy.port,
      version: Number(proxy.version || 1),
      hasCredentials: proxy.hasCredentials === true,
      usernameHint: proxy.usernameHint || null,
      encryptionMode: "CLIENT_E2E_V1",
      keyVersion: opaqueCredentials?.keyVersion ?? null,
      username: null,
      password: null,
      opaqueCredentials,
    },
  };
}

async function assertBatchKeyAccess({ tx, agencyId, userId, deviceId, member, rows, requestsById, failures }) {
  // Keep shared crypto authority checks even if local validation rejects every
  // requested envelope. Non-secret DIRECT metadata needs no crypto enrollment.
  const needsCryptoAuthority = rows.some((row) => {
    const request = requestsById.get(row.id);
    return (request?.session && row.sessionState?.status === "ACTIVE")
      || (request?.network && row.networkProfile?.mode === "PROXY" && row.networkProfile?.proxyEndpoint?.hasCredentials);
  });
  const requirements = [];
  for (const row of rows) {
    const request = requestsById.get(row.id);
    if (!request || failures.has(row.id)) continue;
    try {
      const creatorRequirements = requiredKey(row, request).map((keyVersion) => {
        const state = row.cryptoKeyState || null;
        if (!state || Number(state.activeVersion) !== keyVersion) {
          throw codedError("CRYPTO_CREATOR_KEY_VERSION_CONFLICT", "Creator encryption key version is stale or not initialized", 409, { creatorId: row.id, currentVersion: state?.activeVersion || null });
        }
        return { creatorId: row.id, keyVersion, rootVersion: Number(state.rootVersion || 1) };
      });
      requirements.push(...creatorRequirements);
    } catch (error) {
      recordCreatorFailure(failures, row.id, error);
    }
  }
  if (!needsCryptoAuthority) return;

  const identity = await tx.deviceCryptoIdentity.findUnique({ where: { agencyId_deviceId: { agencyId, deviceId } } });
  assertIdentity(identity, { agencyId, userId });

  if (!isOwner(member)) {
    if (!requirements.length) return;
    const creatorIds = Array.from(new Set(requirements.map((x) => x.creatorId)));
    const wraps = await tx.creatorDeviceKeyWrap.findMany({
      where: { agencyId, deviceId, revokedAt: null, creatorId: { in: creatorIds } },
      select: { creatorId: true, keyVersion: true },
    });
    const allowed = new Set(wraps.map((row) => `${row.creatorId}|${Number(row.keyVersion)}`));
    for (const required of requirements) {
      if (!allowed.has(`${required.creatorId}|${required.keyVersion}`)) {
        recordCreatorFailure(failures, required.creatorId, codedError("CRYPTO_CREATOR_KEY_NOT_ENROLLED", "This device is not enrolled for the creator encryption key", 403));
      }
    }
    return;
  }

  const root = await tx.agencyCryptoRoot.findUnique({ where: { agencyId } });
  if (!root || root.status !== "ACTIVE") throw codedError("CRYPTO_ROOT_NOT_INITIALIZED", "Agency encryption root is not initialized", 409);
  if (!requirements.length) return;
  const currentRootVersion = Number(root.version);
  const requiredVersions = Array.from(new Set(requirements.map((x) => x.rootVersion)));
  const wrapVersions = Array.from(new Set([...requiredVersions, currentRootVersion]));
  const wraps = await tx.agencyCryptoOwnerKeyWrap.findMany({
    where: { agencyId, deviceId, revokedAt: null, rootVersion: { in: wrapVersions } },
    select: { rootVersion: true },
  });
  const direct = new Set(wraps.map((row) => Number(row.rootVersion)));
  const bridgeFrom = requiredVersions.filter((version) => version < currentRootVersion && !direct.has(version));
  const bridges = bridgeFrom.length
    ? await tx.agencyCryptoRootBridge.findMany({
      where: { agencyId, fromVersion: { in: bridgeFrom }, toVersion: currentRootVersion, retiredAt: null },
      select: { fromVersion: true },
    })
    : [];
  const bridged = new Set(bridges.map((row) => Number(row.fromVersion)));
  const hasCurrent = direct.has(currentRootVersion);
  for (const required of requirements) {
    const rootVersion = required.rootVersion;
    const allowed = direct.has(rootVersion) || (hasCurrent && rootVersion < currentRootVersion && bridged.has(rootVersion));
    if (!allowed) {
      recordCreatorFailure(failures, required.creatorId, codedError("CRYPTO_OWNER_KEY_NOT_ENROLLED", "This owner device cannot reach the Agency Master Key generation required by this creator", 403));
    }
  }
}

async function buildDesktopSecretDelta({ db, agencyId, userId, member, deviceId, requests }) {
  const normalized = normalizeRequests(requests);
  if (!normalized.length) return { ok: true, items: [] };
  return serializableRead(db, async (tx) => {
    let liveMember;
    try {
      liveMember = await readCurrentDesktopMemberAuthority({
        db: tx, agencyId, userId, memberId: member?.id || null,
      });
    } catch (error) {
      if (error?.code === "DESKTOP_MEMBER_AUTHORITY_REVOKED") {
        throw codedError("DESKTOP_SECRET_MEMBER_INACTIVE", "Agency membership, User, or Agency is no longer operationally active", 403);
      }
      throw error;
    }
    const ids = normalized.map((x) => x.creatorId);
    const rows = await tx.creatorAccount.findMany({
      where: { agencyId, deletedAt: null, id: { in: ids } },
      select: {
        id: true, agencyId: true, displayName: true, username: true, remoteId: true, status: true,
        sessionState: true,
        cryptoKeyState: { select: { activeVersion: true, rootVersion: true } },
        networkProfile: {
          select: {
            creatorId: true, mode: true, proxyEndpointId: true, version: true, updatedAt: true,
            proxyEndpoint: true,
          },
        },
      },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const failures = new Map();
    for (const request of normalized) {
      const row = byId.get(request.creatorId);
      try {
        if (!row) throw codedError("CREATOR_NOT_FOUND", "Creator not found", 404);
        if (!canAccessCreator(liveMember, request.creatorId)) {
          throw codedError("DESKTOP_SECRET_CREATOR_ACCESS_REVOKED", "Creator access was revoked before secret delta could be read", 403);
        }
        if (request.session && row.sessionState?.status === "ACTIVE") assertCreatorSessionTargetActive(row);
      } catch (error) {
        recordCreatorFailure(failures, request.creatorId, error);
      }
    }
    const requestsById = new Map(normalized.map((x) => [x.creatorId, x]));
    await assertBatchKeyAccess({ tx, agencyId, userId, deviceId, member: liveMember, rows, requestsById, failures });
    const creatorCatalogGeneration = await currentCreatorCatalogGeneration({ db: tx, agencyId });
    return {
      ok: true,
      authority: desktopAuthorityProof(liveMember, creatorCatalogGeneration),
      items: normalized.map((request) => {
        if (!failures.has(request.creatorId)) {
          const row = byId.get(request.creatorId);
          try {
            return {
              creatorId: request.creatorId,
              ...(request.session ? { session: publicState(row.sessionState, { includePayload: true }) } : {}),
              ...(request.network ? { network: networkRuntime(row) } : {}),
            };
          } catch (error) {
            recordCreatorFailure(failures, request.creatorId, error);
          }
        }
        // Omit both secret fields: old clients reject this creator's missing
        // component while still resolving healthy items in the same batch.
        return { creatorId: request.creatorId, error: failures.get(request.creatorId) };
      }),
    };
  });
}

module.exports = { normalizeRequests, buildDesktopSecretDelta };
