
const { runDbTransaction } = require("./db-transaction-service");
const jwt = require("jsonwebtoken");
const prisma = require("../prisma");
const { randomToken, randomCode, sha256, addMinutes, addDays } = require("../utils/crypto");
const { signAccessToken, refreshTokenDays } = require("../utils/tokens");
const { resolveRefreshDeviceBinding } = require("../utils/device-binding");
const { verificationPayload, passwordResetPayload } = require("./email-service");
const { enqueueAuthMail, deliverAuthMail, deliverAuthMailForRequest } = require("./auth-mail-outbox-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { authorizeAuthorizationHistoryPublisher } = require("./authorization-history-write-contract");
const {
  acquireAuthorizationUserLock,
  acquireAuthorizationDeviceLock,
  acquireAuthorizationLineageLock,
  lockCurrentLoginAuthority,
  lockCurrentRefreshSession,
  isRefreshRotationRetry,
  withAuthorizationUserLock,
} = require("./authorization-session-authority-service");

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    avatarRevision: user.avatarRevision,
    emailVerifiedAt: user.emailVerifiedAt,
    lastLoginAt: user.lastLoginAt,
    disabledAt: user.disabledAt || null,
    createdAt: user.createdAt,
  };
}

function accessTokenExpiry(accessToken) {
  try {
    const decoded = jwt.decode(accessToken);
    if (decoded?.exp) return new Date(decoded.exp * 1000);
  } catch (_) {}
  return new Date(Date.now() + 15 * 60 * 1000);
}

function refreshDaysForRememberDevice(rememberDevice) {
  if (rememberDevice) {
    const n = Number(process.env.REFRESH_TOKEN_REMEMBER_DAYS || 90);
    return Number.isFinite(n) && n > 0 ? n : 90;
  }
  return refreshTokenDays();
}

async function authorizationSessionWasUsed(db, authorizationSessionId) {
  const normalized = String(authorizationSessionId || "").trim();
  if (!normalized) return false;
  const raw = await db.refreshSession.findFirst({
    where: { authorizationSessionId: normalized },
    select: { id: true },
  });
  if (raw) return true;
  if (db.authorizationSessionBoundary?.findUnique) {
    const boundary = await db.authorizationSessionBoundary.findUnique({
      where: { authorizationSessionId: normalized },
      select: { authorizationSessionId: true },
    });
    if (boundary) return true;
  }
  return false;
}

async function getPrimaryMembership(userId) {
  return prisma.agencyMember.findFirst({
    where: {
      userId,
      deletedAt: null,
      deactivatedAt: null,
      agency: { deletedAt: null },
    },
    include: { agency: true },
    orderBy: { createdAt: "asc" },
  });
}

async function createAuthToken({ userId, type, ttlMinutes = 30, withCode = false }) {
  const token = randomToken(32);
  const code = withCode ? randomCode() : null;

  await prisma.authToken.create({
    data: {
      userId,
      type,
      tokenHash: sha256(token),
      codeHash: code ? sha256(code) : null,
      expiresAt: addMinutes(ttlMinutes),
    },
  });

  return { token, code };
}

async function enqueueNewAuthMail(tx, current, kind, now) {
    const token=randomToken(32),code=kind === "EMAIL_VERIFY" ? String(require("node:crypto").randomInt(100000,1000000)) : null;
    const expiresAt=new Date(now.getTime()+30*60_000);
    await tx.authToken.updateMany({where:{userId:current.id,type:kind,usedAt:null},data:{usedAt:now}});
    const row=await tx.authToken.create({data:{userId:current.id,type:kind,tokenHash:sha256(token),codeHash:code?sha256(code):null,expiresAt}});
    return enqueueAuthMail(tx,{userId:current.id,authTokenId:row.id,kind,expiresAt,payload:kind === "EMAIL_VERIFY" ? verificationPayload({email:current.email,token,code}) : passwordResetPayload({email:current.email,token})});
}
async function enqueueInitialEmailVerification(tx, user) {
  return enqueueNewAuthMail(tx, user, "EMAIL_VERIFY", await dbAuthorityNow({ db: tx }));
}

async function issueAuthMail(user, kind, { web = false } = {}) {
  const id = await withAuthorizationUserLock({ db: prisma, userId: user.id, work: async tx => {
    await tx.$queryRawUnsafe('SELECT "id" FROM "User" WHERE "id"=$1 FOR UPDATE', user.id);
    const current = await tx.user.findUnique({where:{id:user.id}});
    if (!current || current.disabledAt || (kind === "PASSWORD_RESET" && current.passwordHash !== user.passwordHash))
      throw Object.assign(new Error("Account credentials changed; request a new email"), {code:"AUTH_MAIL_STALE",status:409});
    if (kind === "EMAIL_VERIFY" && current.emailVerifiedAt) return null;
    const now = await dbAuthorityNow({db:tx});
    // Duplicate submits and a lost HTTP reply reuse one valid issuance during
    // the cooldown. No second token or provider identity is created.
    const [recent] = await tx.$queryRawUnsafe('SELECT m."id" FROM "AuthMailOutbox" m JOIN "AuthToken" t ON t."id"=m."authTokenId" WHERE m."userId"=$1 AND m."kind"=$2 AND m."createdAt">$3 AND t."usedAt" IS NULL AND t."expiresAt">$4 AND m."status" NOT IN (\'FAILED\',\'EXPIRED\') ORDER BY m."createdAt" DESC LIMIT 1',user.id,kind,new Date(now.getTime()-60_000),now);
    if(recent) return recent.id;
    return enqueueNewAuthMail(tx, current, kind, now);
  }});
  const emailResult=id ? await (web ? deliverAuthMailForRequest : deliverAuthMail)({db:prisma,id}) : {ok:true,alreadyVerified:true};
  return { emailResult };
}
async function issueEmailVerification(user, options) { return issueAuthMail(user,"EMAIL_VERIFY",options); }
async function issuePasswordReset(user, options) { return issueAuthMail(user,"PASSWORD_RESET",options); }

async function createRefreshSession({
  userId,
  agencyId,
  userAgent,
  ipAddress,
  rememberDevice = false,
  deviceId = null,
  client = null,
  impersonatedByAdminId = null,
  authorizationSessionId = null,
  db = prisma,
}) {
  if (impersonatedByAdminId) throw Object.assign(new Error("Customer impersonation is retired"), {code:"LEGACY_IMPERSONATION_RETIRED",status:410});
  const refreshToken = randomToken(48);
  const authorityNow = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const expiresAt = new Date(authorityNow.getTime() + refreshDaysForRememberDevice(rememberDevice) * 24 * 60 * 60 * 1000);

  const row = await db.refreshSession.create({
    data: {
      userId,
      agencyId,
      tokenHash: sha256(refreshToken),
      userAgent: userAgent || null,
      ipAddress: ipAddress || null,
      expiresAt,
      rememberDevice: rememberDevice === true,
      deviceId: deviceId || null,
      client: client || null,
      impersonatedByAdminId: null,
      authorizationSessionId: authorizationSessionId || null,
    },
    select: { id: true },
  });

  return { refreshToken, expiresAt, id: row.id, authorizationSessionId: authorizationSessionId || null };
}

async function issueLoginTokens({
  user, membership, req, rememberDevice = false, deviceId = null, client = null, authorizationScopeIncarnation = null, verifyDevicePrincipal = false, prepareResponse = null,
}) {
  // Rolling activation mirrors refresh adoption. A lineage-aware Desktop brings
  // the durable incarnation it already owns; a legacy client that cannot persist
  // the server field remains NULL-lineage until a later upgraded refresh adopts
  // its local incarnation. Never invent a hidden random lineage for legacy login.
  const requestedAuthorizationSessionId = String(authorizationScopeIncarnation || "").trim().slice(0, 220) || null;
  const authorizationSessionId = requestedAuthorizationSessionId;
  const committed = await runDbTransaction(prisma, async (tx) => {
    await authorizeAuthorizationHistoryPublisher(tx);
    // Canonical lock order for authentication publication:
    // user -> device -> current User/Member/Agency rows.  The user lock is
    // shared by refresh rotation and refresh-only logout/revoke writers; the
    // row SHARE fence composes with business authority writers that mutate
    // User, AgencyMember or Agency without needing another advisory authority.
    await acquireAuthorizationUserLock(tx, { userId: user.id });
    await acquireAuthorizationDeviceLock(tx, { userId: user.id, agencyId: membership.agencyId, deviceId });
    await lockCurrentLoginAuthority(tx, {
      userId: user.id,
      agencyId: membership.agencyId,
      memberId: membership.id,
      expectedAccessEpoch: membership.accessEpoch,
      expectedPasswordHash: user.passwordHash || null,
    });

    if (deviceId || verifyDevicePrincipal) {
      await require("./principal-device-context-service").assertPrincipalDeviceContext({
        db: tx, userId: user.id, agencyId: membership.agencyId, deviceId,
      });
    }

    if (authorizationSessionId) {
      // The Desktop incarnation is a global authorization-generation identity,
      // not merely a device-local label. Serialize its first publication and
      // reject any historical reuse before creating the login refresh session.
      await acquireAuthorizationLineageLock(tx, authorizationSessionId);
      const collision = await authorizationSessionWasUsed(tx, authorizationSessionId);
      if (collision) {
        const error = new Error("Authorization generation was already used by another session");
        error.code = "AUTHORIZATION_SESSION_COLLISION";
        error.status = 409;
        throw error;
      }
    }

    const publicationNow = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const updatedUser = await tx.user.update({
      where: { id: user.id },
      data: { lastLoginAt: publicationNow },
    });

    // Publish the new lineage first. Revoking older same-device lineages after
    // this point cannot accidentally terminate the new generation.
    const created = await createRefreshSession({
      userId: user.id,
      agencyId: membership.agencyId,
      userAgent: req?.headers?.["user-agent"] || null,
      ipAddress: req?.ip || null,
      rememberDevice,
      deviceId,
      client,
      authorizationSessionId,
      db: tx,
    });
    const boundDeviceId = String(deviceId || "").trim();
    if (boundDeviceId) {
      await tx.refreshSession.updateMany({
        where: {
          userId: user.id,
          agencyId: membership.agencyId,
          deviceId: boundDeviceId,
          revokedAt: null,
          expiresAt: { gt: publicationNow },
          id: { not: created.id },
        },
        data: { revokedAt: publicationNow },
      });
    }
    const accessToken = signAccessToken({
      userId: user.id,
      agencyId: membership.agencyId,
      role: membership.role,
      deviceId: deviceId || null,
      authorizationSessionId,
    });
    // Prepare asynchronous response dependencies before committing retirement
    // of the old credentials. A response-read failure must leave login retryable.
    const responseContext = prepareResponse
      ? await prepareResponse({ db: tx, user: updatedUser, membership, deviceId }) : null;
    return { ...created, user: updatedUser, accessToken, responseContext };
  });

  return {
    accessToken: committed.accessToken,
    refreshToken: committed.refreshToken,
    accessTokenExpiresAt: accessTokenExpiry(committed.accessToken),
    refreshTokenExpiresAt: committed.expiresAt,
    authorizationSessionId,
    user: committed.user,
    responseContext: committed.responseContext,
  };
}

async function consumeEmailVerification(userId, where) {
  return withAuthorizationUserLock({db:prisma,userId,work:async tx=>{
    await tx.$queryRawUnsafe('SELECT "id" FROM "User" WHERE "id"=$1 FOR UPDATE',userId);
    const user=await tx.user.findUnique({where:{id:userId}});
    if(!user||user.disabledAt)return {ok:false,code:"TOKEN_INVALID",error:"Verification is unavailable"};
    const now=await dbAuthorityNow({db:tx});
    const record=await tx.authToken.findFirst({where:{...where,userId,type:"EMAIL_VERIFY",usedAt:null,expiresAt:{gt:now}},orderBy:{createdAt:"desc"}});
    if(!record)return {ok:false,code:"TOKEN_INVALID",error:"Verification token is invalid, used or expired"};
    const changed=await tx.authToken.updateMany({where:{id:record.id,usedAt:null,expiresAt:{gt:now}},data:{usedAt:now}});
    if(changed.count!==1)return {ok:false,code:"TOKEN_USED",error:"Verification token was already used"};
    // Consume every sibling code under the same User fence. A stale pre-read
    // cannot overwrite a newer email verification timestamp.
    await tx.authToken.updateMany({where:{userId,type:"EMAIL_VERIFY",usedAt:null},data:{usedAt:now}});
    return {ok:true,user:await tx.user.update({where:{id:userId},data:{emailVerifiedAt:user.emailVerifiedAt||now}})};
  }});
}
async function verifyEmailByToken(token) {
  const tokenHash=sha256(token);
  const record=await prisma.authToken.findUnique({where:{tokenHash},select:{userId:true,type:true}});
  if(!record||record.type!=="EMAIL_VERIFY")return {ok:false,code:"TOKEN_INVALID",error:"Verification token is invalid"};
  return consumeEmailVerification(record.userId,{tokenHash});
}
async function verifyEmailByCode({email,code}) {
  const user=await prisma.user.findUnique({where:{email:String(email).toLowerCase().trim()},select:{id:true}});
  if(!user)return {ok:false,code:"CODE_INVALID",error:"Verification code is invalid or expired"};
  return consumeEmailVerification(user.id,{codeHash:sha256(code)});
}

function refreshRevocationScope(session, now) {
  const base = { userId: session.userId, agencyId: session.agencyId, revokedAt: null, expiresAt: { gt: now } };
  // Possession of an old token authorizes revocation of its own login lineage,
  // never a fresh login on the same device or a different agency.
  return session.authorizationSessionId
    ? { ...base, deviceId: session.deviceId || null, authorizationSessionId: session.authorizationSessionId }
    : { ...base, id: session.id }; // no inferred family for a legacy NULL lineage
}
async function revokeRefreshReuseScope(session) {
  return withAuthorizationUserLock({ db: prisma, userId: session.userId, work: async (tx) => {
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const current = await tx.refreshSession.findUnique({ where: { id: session.id } });
    if (!current) return { count: 0 };
    return tx.refreshSession.updateMany({ where: refreshRevocationScope(current, now), data: { revokedAt: now } });
  } });
}

async function refreshAccessToken({ refreshToken, req, deviceId = null, client = null, authorizationScopeIncarnation = null, prepareResponse = null }) {
  const tokenHash = sha256(refreshToken);

  const session = await prisma.refreshSession.findUnique({
    where: { tokenHash },
    include: { user: true },
  });

  const now = await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });

  if (!session || session.expiresAt < now) {
    return { ok: false, code: "REFRESH_INVALID", error: "Refresh token is invalid or expired" };
  }

  // Refuse legacy support before generic reuse handling: a stale support token
  // must not revoke the real customer's direct sessions as a side effect.
  if (session.impersonatedByAdminId) return {ok:false,code:"LEGACY_IMPERSONATION_RETIRED",error:"Support sessions cannot refresh customer access"};
  const requestedIncarnation = String(authorizationScopeIncarnation || "").trim().slice(0, 220) || null;
  const retryIdentity = {
    deviceId: String(deviceId || "").trim(),
    authorizationSessionId: requestedIncarnation,
  };
  if (session.revokedAt && !isRefreshRotationRetry(session, retryIdentity, now)) {
    await revokeRefreshReuseScope(session);
    return { ok: false, code: "REFRESH_REUSED", error: "Refresh token reuse detected. Please sign in again." };
  }

  if (session.user.disabledAt) {
    return { ok: false, code: "USER_DISABLED", error: "User is disabled" };
  }

  const membership = await prisma.agencyMember.findFirst({
    where: {
      userId: session.userId,
      agencyId: session.agencyId,
      deletedAt: null,
      deactivatedAt: null,
      agency: { deletedAt: null },
    },
    include: { agency: true },
  });

  if (!membership) {
    return { ok: false, code: "SESSION_AGENCY_INVALID", error: "Session agency is invalid" };
  }

  const deviceBinding = resolveRefreshDeviceBinding(session.deviceId, deviceId);
  if (!deviceBinding.ok) return deviceBinding;
  const effectiveDeviceId = deviceBinding.deviceId;
  const existingLineage = String(session.authorizationSessionId || "").trim() || null;

  if (existingLineage && requestedIncarnation && requestedIncarnation !== existingLineage) {
    return { ok: false, code: "AUTHORIZATION_SESSION_MISMATCH", error: "Refresh session belongs to a different authorization generation" };
  }

  const nextRefreshToken = randomToken(48);
  let authorizationSessionId = existingLineage;
  let nextRefreshExpiresAt = null;
  let accessToken;
  let responseContext = null;

  try {
    const rotated = await runDbTransaction(prisma, async (tx) => {
      await authorizeAuthorizationHistoryPublisher(tx);
      await acquireAuthorizationUserLock(tx, { userId: session.userId });
      await acquireAuthorizationDeviceLock(tx, {
        userId: session.userId, agencyId: session.agencyId, deviceId: effectiveDeviceId,
      });
      await lockCurrentLoginAuthority(tx, {
        userId: session.userId,
        agencyId: session.agencyId,
        memberId: membership.id,
        expectedAccessEpoch: membership.accessEpoch,
      });
      // Request-time refresh validation is not a commit fence. Re-lock the
      // exact source token after USER/DEVICE. Only a live source or an
      // explicitly bound, recent rotation may continue. Its current successor
      // is consumed conditionally in this same transaction.
      const sourceSession = await lockCurrentRefreshSession(tx, {
        sessionId: session.id,
        retryIdentity,
        tokenHash,
        userId: session.userId,
        agencyId: session.agencyId,
      });
      if (sourceSession.impersonatedByAdminId) throw Object.assign(new Error("Customer impersonation is retired"), {code:"LEGACY_IMPERSONATION_RETIRED",status:410});
      if (effectiveDeviceId) {
        await require("./principal-device-context-service").assertPrincipalDeviceContext({
          db: tx, userId: session.userId, agencyId: session.agencyId, deviceId: effectiveDeviceId,
        });
      }
      const sourceLineage = String(sourceSession.authorizationSessionId || "").trim() || null;
      if (sourceLineage && requestedIncarnation && requestedIncarnation !== sourceLineage) {
        const error = new Error("Refresh session belongs to a different authorization generation");
        error.code = "AUTHORIZATION_SESSION_MISMATCH";
        error.status = 401;
        throw error;
      }
      let authorizationSessionId = sourceLineage;
      const adoptingLegacyLineage = !authorizationSessionId && Boolean(requestedIncarnation);
      if (adoptingLegacyLineage) {
        // The same Desktop incarnation must not be concurrently adopted by a
        // different device/legacy chain after both transactions observe the
        // collision lookup as empty. Serialize the global incarnation identity
        // before performing the historical-use check.
        await acquireAuthorizationLineageLock(tx, requestedIncarnation);
        // Rolling upgrade: only a lineage-aware Desktop may convert a legacy
        // NULL-lineage refresh chain into the durable incarnation it already
        // persisted locally. A legacy Desktop that does not send an incarnation
        // must remain NULL-lineage across refresh rotation; otherwise a
        // Backend-first rollout invents a hidden random lineage that the old
        // client cannot persist and the upgraded client can never adopt.
        authorizationSessionId = requestedIncarnation;
        const collision = await authorizationSessionWasUsed(tx, authorizationSessionId);
        if (collision) {
          const error = new Error("AUTHORIZATION_SESSION_COLLISION");
          error.code = "AUTHORIZATION_SESSION_COLLISION";
          throw error;
        }
      }

      const rotationNow = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
      const retry = Boolean(sourceSession.revokedAt);
      if (retry && !isRefreshRotationRetry(sourceSession, retryIdentity, rotationNow)) {
        throw Object.assign(new Error("REFRESH_REUSED"), { code: "REFRESH_REUSED" });
      }
      const nextExpiresAt = new Date(rotationNow.getTime() + refreshDaysForRememberDevice(session.rememberDevice) * 24 * 60 * 60 * 1000);

      // Replacement first: the DB boundary trigger on the old token observes
      // another live row with the same lineage and therefore does not terminate
      // the login generation during ordinary refresh rotation.
      const replacement = await tx.refreshSession.create({
        data: {
          userId: session.userId,
          agencyId: session.agencyId,
          tokenHash: sha256(nextRefreshToken),
          userAgent: req?.headers?.["user-agent"] || session.userAgent,
          ipAddress: req?.ip || session.ipAddress,
          expiresAt: nextExpiresAt,
          rememberDevice: session.rememberDevice === true,
          deviceId: effectiveDeviceId,
          client: client || session.client,
          impersonatedByAdminId: null,
          authorizationSessionId,
          lastUsedAt: rotationNow,
        },
        select: { id: true },
      });

      // A retry consumes only the original's current, live and unrotated
      // successor. A failed compare-and-set rolls back the insert as well.
      // lastUsedAt is initialized on creation, so it cannot identify rotation.
      const revoked = await tx.refreshSession.updateMany(retry ? {
        where: {
          ...refreshRevocationScope(sourceSession, rotationNow),
          id: sourceSession.replacedBySessionId,
          impersonatedByAdminId: null,
          rotatedAt: null,
          replacedBySessionId: null,
        },
        data: { revokedAt: rotationNow },
      } : {
        where: { id: session.id, revokedAt: null },
        data: {
          revokedAt: rotationNow,
          rotatedAt: rotationNow,
          replacedBySessionId: replacement.id,
          lastUsedAt: rotationNow,
          ipAddress: req?.ip || session.ipAddress,
          userAgent: req?.headers?.["user-agent"] || session.userAgent,
          deviceId: effectiveDeviceId,
          client: client || session.client,
          ...(adoptingLegacyLineage ? { authorizationSessionId } : {}),
        },
      });
      if (revoked.count !== 1) {
        const error = new Error("REFRESH_REUSED");
        error.code = "REFRESH_REUSED";
        throw error;
      }
      if (retry) {
        // Keep the first rotation time fixed, including across concurrent
        // retries. The source row remains locked until the response commits.
        await tx.refreshSession.update({
          where: { id: sourceSession.id },
          data: { replacedBySessionId: replacement.id },
          select: { id: true },
        });
      }

      if (adoptingLegacyLineage && effectiveDeviceId) {
        // Pre-lineage versions could leave multiple active refresh chains on a
        // single logical device. Once one chain is adopted into the server
        // lineage, revoke every remaining live NULL-lineage chain for the same
        // user/agency/device. Otherwise an old access JWT without a lineage
        // could still authenticate through one of those spare legacy rows.
        await tx.refreshSession.updateMany({
          where: {
            userId: session.userId,
            agencyId: session.agencyId,
            deviceId: effectiveDeviceId,
            revokedAt: null,
            expiresAt: { gt: rotationNow },
            authorizationSessionId: null,
            id: { not: replacement.id },
          },
          data: { revokedAt: rotationNow },
        });
      }
      const accessToken = signAccessToken({
        userId: session.userId,
        agencyId: session.agencyId,
        role: membership.role,
        deviceId: effectiveDeviceId,
        authorizationSessionId,
      });
      const responseContext = prepareResponse
        ? await prepareResponse({ db: tx, user: session.user, membership, deviceId: effectiveDeviceId }) : null;
      return { replacement, authorizationSessionId, nextExpiresAt, accessToken, responseContext };
    });
    if (!rotated) throw Object.assign(new Error("REFRESH_REUSED"), { code: "REFRESH_REUSED" });
    authorizationSessionId = rotated.authorizationSessionId;
    nextRefreshExpiresAt = rotated.nextExpiresAt;
    accessToken = rotated.accessToken;
    responseContext = rotated.responseContext;
  } catch (error) {
    if (error?.code === "AUTHORIZATION_SESSION_COLLISION") {
      return { ok: false, code: "AUTHORIZATION_SESSION_COLLISION", error: "Authorization generation was already used by another session" };
    }
    if (error?.code === "AUTHORIZATION_SESSION_MISMATCH") {
      return { ok: false, code: "AUTHORIZATION_SESSION_MISMATCH", error: error?.message || "Refresh session belongs to a different authorization generation" };
    }
    if (error?.code === "AUTH_DEVICE_PRINCIPAL_MISMATCH") {
      return { ok: false, code: error.code, error: error.message };
    }
    if (error?.code === "REFRESH_INVALID") {
      return { ok: false, code: "REFRESH_INVALID", error: error?.message || "Refresh token is invalid or expired" };
    }
    if (["AUTHORIZATION_CHANGED", "AUTHORIZATION_GENERATION_CHANGED", "CREDENTIAL_GENERATION_CHANGED"].includes(String(error?.code || ""))) {
      return { ok: false, code: String(error.code), error: error?.message || "Authorization changed. Please sign in again." };
    }
    if (error?.code === "REFRESH_REUSED") {
      await revokeRefreshReuseScope({ ...session, deviceId: effectiveDeviceId || session.deviceId });
      return { ok: false, code: "REFRESH_REUSED", error: "Refresh token reuse detected. Please sign in again." };
    }
    throw error;
  }

  return {
    ok: true,
    accessToken,
    accessTokenExpiresAt: accessTokenExpiry(accessToken),
    refreshToken: nextRefreshToken,
    refreshTokenExpiresAt: nextRefreshExpiresAt,
    authorizationSessionId,
    user: session.user,
    membership,
    responseContext,
  };
}

async function revokeRefreshToken(refreshToken) {
  if (!refreshToken) return { ok: true };
  const tokenHash = sha256(refreshToken);
  const session = await prisma.refreshSession.findUnique({ where: { tokenHash } });
  if (!session || session.impersonatedByAdminId) return { ok: true };
  const boundDeviceId = String(session.deviceId || "").trim();
  await withAuthorizationUserLock({ db: prisma, userId: session.userId, work: async (tx) => {
    await acquireAuthorizationDeviceLock(tx, {
      userId: session.userId,
      agencyId: session.agencyId,
      deviceId: boundDeviceId,
    });
    const revokeNow = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const current = await tx.refreshSession.findUnique({ where: { id: session.id } });
    if (!current) return;
    await tx.refreshSession.updateMany({
      where: refreshRevocationScope(current, revokeNow),
      data: { revokedAt: revokeNow },
    });
  } });
  return { ok: true };
}

module.exports = {
  enqueueInitialEmailVerification,
  publicUser,
  refreshRevocationScope,
  getPrimaryMembership,
  issueEmailVerification,
  issuePasswordReset,
  issueLoginTokens,
  verifyEmailByToken,
  verifyEmailByCode,
  refreshAccessToken,
  revokeRefreshToken,
  accessTokenExpiry,
};
