"use strict";

// Persistence port for the existing in-memory authority unit fixtures. These
// tests retain their original behavior assertions; actual DDL, constraints,
// rollback and concurrent boundaries are covered by the PGlite/Prisma suite.
function installCustomManualAttemptRows(db) {
  const attempts = new Map(), permissions = new Map();
  const key = values => JSON.stringify(values);
  const clone = value => value == null ? value : structuredClone(value);
  const query = db.$queryRawUnsafe?.bind(db), execute = db.$executeRawUnsafe?.bind(db);
  db.$queryRawUnsafe = async (sql, ...args) => {
    if (!query && sql === 'SELECT clock_timestamp() AS "authorityNow"') return [{authorityNow: new Date()}];
    if (sql.startsWith('SELECT * FROM "CustomManualWriteAttempt"')) {
      const row = attempts.get(key(args.slice(0, 2)));
      return row ? [clone(row)] : [];
    }
    if (sql.startsWith('SELECT * FROM "CustomManualPermissionRequest"')) {
      const row = sql.includes('WHERE "writeId"=')
        ? [...permissions.values()].find(item => item.writeId === args[0] && item.writeCommitRevision === args[1])
        : permissions.get(key(args.slice(0, 3)));
      return row ? [clone(row)] : [];
    }
    if (query) return query(sql, ...args);
    throw new Error(`Unimplemented fixture query: ${sql}`);
  };
  db.$executeRawUnsafe = async (sql, ...args) => {
    if (sql.startsWith('INSERT INTO "CustomManualPermissionRequest"')) {
      const [agencyId, deviceId, permissionRequestId, creatorId, actorUserId, requestDigest, writeId, writeCommitRevision] = args;
      const id = key([agencyId, deviceId, permissionRequestId]);
      if (permissions.has(id)) return 0;
      permissions.set(id, { agencyId, deviceId, permissionRequestId, creatorId, actorUserId, requestDigest, writeId, writeCommitRevision });
      return 1;
    }
    if (sql.startsWith('INSERT INTO "CustomManualWriteAttempt"')) {
      const [writeId, writeCommitRevision, agencyId, creatorId, deviceId, actorUserId, actorMemberId, permissionRequestId, requestDigest, binding, tokenHashes] = args;
      const id = key([writeId, writeCommitRevision]);
      if (attempts.has(id)) return 0;
      attempts.set(id, { writeId, writeCommitRevision, agencyId, creatorId, deviceId, actorUserId, actorMemberId,
        permissionRequestId, requestDigest, binding: JSON.parse(binding), tokenHashes: JSON.parse(tokenHashes),
        receipt: null, acknowledgement: null, settledAt: null, clientAcknowledgedAt: null });
      return 1;
    }
    if (sql.startsWith('UPDATE "CustomManualWriteAttempt"')) {
      const row = attempts.get(key(args.slice(0, 2)));
      if (!row || (sql.includes('AND "receipt" IS NULL') && row.receipt)) return 0;
      if (sql.includes('SET "tokenHashes"=')) row.tokenHashes.push(...JSON.parse(args[2]));
      else if (sql.includes('SET "receipt"=')) Object.assign(row, { receipt: JSON.parse(args[2]), acknowledgement: JSON.parse(args[3]), settledAt: args[4] });
      else if (sql.includes('SET "clientAcknowledgedAt"=')) row.clientAcknowledgedAt ||= new Date();
      else throw new Error(`Unimplemented fixture mutation: ${sql}`);
      return 1;
    }
    if (execute) return execute(sql, ...args);
    throw new Error(`Unimplemented fixture mutation: ${sql}`);
  };
}

module.exports = { installCustomManualAttemptRows };
