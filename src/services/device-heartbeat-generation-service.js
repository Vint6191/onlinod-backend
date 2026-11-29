"use strict";

function rootPrisma() { return require("../prisma"); }
const { runDbTransaction } = require("./db-transaction-service");
const {
  acquireAuthorizationUserLock,
  acquireAuthorizationDeviceLock,
  assertCurrentAuthorizationSession,
} = require("./authorization-session-authority-service");

function optionalEpoch(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function staleError(code, message) {
  return Object.assign(new Error(message), { code, status: 409 });
}

async function withHeartbeatMemberGeneration({
  db = null,
  agencyId,
  userId,
  memberId = null,
  expectedAccessEpoch = null,
  authorization = null,
  work,
}) {
  if (!agencyId || !userId || typeof work !== "function") {
    throw new TypeError("heartbeat member generation requires agencyId, userId and work");
  }
  return runDbTransaction(db || rootPrisma(), async (tx) => {
    if (authorization) {
      if (String(authorization.userId || "") !== String(userId)) {
        throw staleError("DEVICE_HEARTBEAT_MEMBER_STALE", "Heartbeat account changed");
      }
      // Serialize liveness and capability publication with logout and refresh.
      // The target agency may differ, but the admitting login must still exist.
      await acquireAuthorizationUserLock(tx, { userId });
      await acquireAuthorizationDeviceLock(tx, authorization);
    }
    if (typeof tx.$queryRawUnsafe === "function") {
      if (memberId) {
        await tx.$queryRawUnsafe(
          `SELECT m."id" FROM "AgencyMember" m
           JOIN "User" u ON u."id"=m."userId"
           JOIN "Agency" a ON a."id"=m."agencyId"
           WHERE m."id"=$1 AND m."agencyId"=$2 AND m."userId"=$3
           FOR SHARE OF m,u,a`,
          String(memberId), String(agencyId), String(userId),
        );
      } else {
        await tx.$queryRawUnsafe(
          `SELECT m."id" FROM "AgencyMember" m
           JOIN "User" u ON u."id"=m."userId"
           JOIN "Agency" a ON a."id"=m."agencyId"
           WHERE m."agencyId"=$1 AND m."userId"=$2
           FOR SHARE OF m,u,a`,
          String(agencyId), String(userId),
        );
      }
    }

    const member = await tx.agencyMember.findFirst({
      where: {
        ...(memberId ? { id: String(memberId) } : {}),
        agencyId: String(agencyId),
        userId: String(userId),
        deletedAt: null,
        deactivatedAt: null,
        agency: { deletedAt: null },
        user: { is: { disabledAt: null } },
      },
    });
    if (!member) throw staleError("DEVICE_HEARTBEAT_MEMBER_STALE", "Agency membership is no longer active");

    const currentAccessEpoch = optionalEpoch(member.accessEpoch);
    if (currentAccessEpoch === null) {
      throw staleError("DEVICE_HEARTBEAT_ACCESS_EPOCH_UNAVAILABLE", "Current member authorization revision is unavailable");
    }
    const expected = optionalEpoch(expectedAccessEpoch);
    if (expected !== null && currentAccessEpoch !== expected) {
      throw staleError("DEVICE_HEARTBEAT_ACCESS_EPOCH_STALE", "Member authorization changed while heartbeat was in flight");
    }

    if (authorization) await assertCurrentAuthorizationSession({ ...authorization, db: tx });

    return work({ tx, member, accessEpoch: currentAccessEpoch });
  });
}

module.exports = { withHeartbeatMemberGeneration };
